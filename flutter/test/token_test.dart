// A token the server refused must never be sent again, and connect() must report the real reason.
import 'dart:async';
import 'dart:convert';

import 'package:byotalk/byotalk.dart';
import 'package:byotalk/src/rest.dart' show AuthManager, RestClient;
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:test/test.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// A server socket under test control.
class FakeSocket implements WebSocketChannel {
  final _in = StreamController<dynamic>();
  final sent = <Map<String, dynamic>>[];
  @override
  int? closeCode;
  @override
  String? closeReason;

  @override
  Stream get stream => _in.stream;
  @override
  late final WebSocketSink sink = _FakeSink(this);
  @override
  Future<void> get ready => Future.value();
  @override
  String? get protocol => null;
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);

  String get token => (sent.first['d'] as Map)['token'] as String;

  void serverClose(int code) {
    closeCode = code;
    _in.close();
  }
}

class _FakeSink implements WebSocketSink {
  final FakeSocket s;
  _FakeSink(this.s);
  @override
  void add(dynamic data) => s.sent.add(jsonDecode(data as String) as Map<String, dynamic>);
  @override
  Future close([int? code, String? reason]) async {}
  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

String jwt(int exp, int n) {
  String b(Object o) => base64Url.encode(utf8.encode(jsonEncode(o))).replaceAll('=', '');
  return '${b({'alg': 'HS256'})}.${b({'exp': exp, 'n': n})}.s';
}

void main() {
  final sockets = <FakeSocket>[];
  setUp(sockets.clear);

  ByoTalkChat chat(Object token) => ByoTalkChat(
      env: 'env_1',
      token: token,
      connector: (_, __) {
        final s = FakeSocket();
        sockets.add(s);
        return s;
      });

  Future<void> until(bool Function() ok) async {
    for (var i = 0; i < 300 && !ok(); i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(ok(), isTrue);
  }

  Future<FakeSocket> socket(int n) async {
    await until(() => sockets.length > n && sockets[n].sent.isNotEmpty);
    return sockets[n];
  }

  group('a refused token', () {
    test('is not sent again while the provider is down', () async {
      var calls = 0;
      final c = chat(() async {
        calls++;
        if (calls == 1) return 'old';
        if (calls == 2) throw Exception('offline');
        return 'new';
      });
      final errors = <ChatException>[];
      c.errors.listen(errors.add);
      unawaited(c.connect().catchError((_) {}));
      final first = await socket(0);
      expect(first.token, 'old');
      first.serverClose(4001);
      expect((await socket(1)).token, 'new');
      expect(sockets, hasLength(2));
      expect(errors.map((e) => (e.code, e.type)), [('token_provider', 'network')]);
      await c.disconnect();
    });

    test('fails with a clear reason when the provider returns it again', () async {
      var calls = 0;
      final c = chat(() async {
        calls++;
        return 'cached';
      });
      final failed = expectLater(
          c.connect(),
          throwsA(isA<ChatException>()
              .having((e) => e.code, 'code', 'token_invalid')
              .having((e) => e.message, 'message', contains('do not cache'))));
      (await socket(0)).serverClose(4001);
      await failed;
      expect(c.connectionState, ChatConnectionState.failed);
      expect(calls, 2);
      expect(sockets, hasLength(1));
    });

    test('a second refusal in a row is final', () async {
      var n = 0;
      final c = chat(() async => 'tok${++n}');
      final failed =
          expectLater(c.connect(), throwsA(isA<ChatException>().having((e) => e.type, 'type', 'authentication')));
      (await socket(0)).serverClose(4001);
      (await socket(1)).serverClose(4001);
      await failed;
      expect(sockets, hasLength(2));
    });
  });

  test('connect() rejects with the real reason', () async {
    final c = chat('static');
    final failed = expectLater(c.connect(), throwsA(isA<ChatException>().having((e) => e.code, 'code', 'forbidden')));
    (await socket(0)).serverClose(4003);
    await failed;
  });

  test('REST gets a new token once after token_expired', () async {
    var n = 0;
    final seen = <String?>[];
    final auth = AuthManager(() async => 'tok${++n}');
    final rest = RestClient('https://api.test', 'env_1', auth, MockClient((r) async {
      seen.add(r.headers['authorization']);
      return seen.length == 1
          ? http.Response('{"error":{"code":"token_expired","type":"authentication","message":"x"}}', 401)
          : http.Response('{}', 200);
    }));
    await rest.request('GET', '/a');
    expect(seen, ['Bearer tok1', 'Bearer tok2']);
  });

  test('invalidate keeps a newer token', () async {
    var n = 0;
    final auth = AuthManager(() async => 'tok${++n}');
    expect(await auth.get(), 'tok1');
    auth.invalidate('tok1');
    expect(await auth.get(), 'tok2');
    auth.invalidate('tok1'); // late answer to an old request
    expect(await auth.get(), 'tok2');
    expect(n, 2);
  });

  test('a device clock that is ahead does not call the provider for every request', () async {
    final exp = DateTime.now().millisecondsSinceEpoch ~/ 1000 - 3600;
    var n = 0;
    final auth = AuthManager(() async => jwt(exp, ++n));
    final first = await auth.get();
    expect(await auth.get(), first);
    expect(n, 1);
    auth.invalidate(first);
    expect(await auth.get(), isNot(first));
  });
}

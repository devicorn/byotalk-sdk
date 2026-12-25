require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = package["name"]
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = "https://byotalk.com"
  s.license      = package["license"]
  s.author       = "ByoTalk"
  s.source       = { :git => "https://github.com/devicorn/byotalk-sdk.git", :tag => "v#{s.version}" }
  s.platform     = :ios, "14.0"
  s.requires_arc = true
  s.source_files = "ios/**/*.{h,m}"
  s.frameworks   = "AVFoundation", "UIKit"
  s.dependency "React-Core"
  s.dependency "react-native-webrtc"
  s.dependency "JitsiWebRTC"
end

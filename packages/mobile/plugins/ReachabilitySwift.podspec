Pod::Spec.new do |s|
  s.name         = 'ReachabilitySwift'
  s.version      = '5.2.4'
  s.module_name = 'Reachability'
  s.homepage     = 'https://github.com/ashleymills/Reachability.swift'
  s.authors      = {
    'Ashley Mills' => 'ashleymills@mac.com'
  }
  s.summary      = 'Replacement for Apple\'s Reachability re-written in Swift with callbacks.'
  s.license      = { :type => 'MIT' }

# Source Info
  s.ios.deployment_target = "12.0"
  s.osx.deployment_target = "10.13"
  s.tvos.deployment_target  = "9.0"
  s.source       =  {
    :http => "https://github.com/ashleymills/Reachability.swift/archive/21d1dc412cfecbe6e34f1f4c4eb88d3f912654a6.tar.gz",
    :sha256 => "aa1d300465a5327fefb871f34589159710f68c1d1c3496c34fd8d57536daefcb"
  }
  s.source_files = 'Sources/Reachability.swift'
  s.resource_bundles = {"ReachabilitySwift" => ["Sources/PrivacyInfo.xcprivacy"]}
  s.framework    = 'SystemConfiguration'
  s.ios.framework    = 'CoreTelephony'

  s.requires_arc = true
  s.swift_version = '5.0'
end

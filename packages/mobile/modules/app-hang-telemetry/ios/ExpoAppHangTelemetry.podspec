Pod::Spec.new do |s|
  s.name           = 'ExpoAppHangTelemetry'
  s.version        = '0.1.0'
  s.summary        = 'Expo module for sparse native lifecycle/route timing breadcrumbs for iOS hang diagnostics'
  s.homepage       = 'https://github.com/asherlc/dofek'
  s.license        = 'MIT'
  s.author         = 'Asher Cohen'
  s.source         = { git: '' }

  s.platform       = :ios, '16.4'
  s.swift_version  = '5.9'

  s.source_files   = '**/*.swift'

  s.dependency 'ExpoModulesCore'
  s.dependency 'RNSentry'
end

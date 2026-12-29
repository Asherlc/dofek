Pod::Spec.new do |spec|
  spec.name = "Sentry"
  spec.version = "9.34.0"
  spec.summary = "Sentry Cocoa SDK static xcframework"
  spec.homepage = "https://github.com/getsentry/sentry-cocoa"
  spec.license = { :type => "MIT", :file => "LICENSE.md" }
  spec.authors = "Sentry"
  spec.source = {
    :git => "https://github.com/getsentry/sentry-cocoa.git",
    :commit => "aa91bcf6bd6f383dbc49f38bf785d1d775c4f751",
  }
  spec.ios.deployment_target = "15.0"
  spec.vendored_frameworks = "Sentry.xcframework"
  spec.frameworks = "Foundation"
  spec.libraries = "c++"

  # Compile the same static slices as the upstream release with the host Xcode.
  # The published framework's older compiler excludes MetricManager support.
  spec.prepare_command = <<~'SHELL'
    set -eu
    sdk_version="$(xcrun --sdk iphoneos --show-sdk-version)"
    if [ "${sdk_version%%.*}" -lt 27 ]; then
      echo "The Sentry Cocoa memory report requires Xcode 27 or later (found iOS SDK $sdk_version)." >&2
      exit 1
    fi

    build_dir="$(mktemp -d)"
    trap 'rm -rf "$build_dir"' EXIT
    for sdk in iphoneos iphonesimulator; do
      xcodebuild archive -project Sentry.xcodeproj -scheme Sentry -configuration Release \
        -sdk "$sdk" -archivePath "$build_dir/$sdk.xcarchive" \
        -derivedDataPath "$build_dir/DerivedData" \
        CODE_SIGNING_ALLOWED=NO SKIP_INSTALL=NO MACH_O_TYPE=staticlib \
        GCC_GENERATE_DEBUGGING_SYMBOLS=NO
      plutil -replace MinimumOSVersion -string 100.0 \
        "$build_dir/$sdk.xcarchive/Products/Library/Frameworks/Sentry.framework/Info.plist"
    done
    xcodebuild -create-xcframework \
      -archive "$build_dir/iphoneos.xcarchive" -framework Sentry.framework \
      -archive "$build_dir/iphonesimulator.xcarchive" -framework Sentry.framework \
      -output Sentry.xcframework
  SHELL
end

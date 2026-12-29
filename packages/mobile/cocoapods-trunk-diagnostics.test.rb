# frozen_string_literal: true
# Podfile fixture run by `pod ipc podfile` in the iOS Native job: real manager,
# synthetic OpenURI/repo-add boundaries, no network or global repos.
require 'pathname'
require 'stringio'
require 'tmpdir'

sentinel = 'SYNTHETIC-SENTINEL-DO-NOT-PRINT'
trunk_url = Pod::TrunkSource::TRUNK_REPO_URL
valid_yaml = "min: 1.0.0\nlast: 1.16.2\n"
http_error = lambda do |code, reason|
  io = StringIO.new("body #{sentinel}")
  io.extend(OpenURI::Meta)
  io.status = [code, reason]
  OpenURI::HTTPError.new(io.status.join(' '), io)
end
diag = ->(*labels) { labels.map { |label| "[cocoapods-trunk-diag] #{label}\n" }.join }
permission = Errno::EACCES.new("permission denied #{sentinel}")
missing = Errno::ENOENT.new("missing path #{sentinel}")
Dir.mktmpdir('trunk-diagnostics-') do |dir|
  manager = Pod::Source::Manager.new(Pathname.new(dir))
  Netrc.define_singleton_method(:read) { {} }
  scenarios = [
    { name: 'cdn_success', probe: -> { StringIO.new(valid_yaml) },
      success: true, diag: '' },
    { name: 'http_git_permission', probe: -> { raise http_error.call('404', "Not Found #{sentinel}") },
      cause: permission, diag: diag.call('probe=http status=404', 'add=git_error cause=permission_denied') },
    { name: 'socket_git_unknown', probe: -> { raise SocketError, "dns #{sentinel}" },
      diag: diag.call('probe=socket_error', 'add=git_error cause=unknown') },
    { name: 'malformed_http_git_unknown', probe: -> { raise http_error.call("4040 #{sentinel}", sentinel) },
      diag: diag.call('probe=http', 'add=git_error cause=unknown') },
    { name: 'psych_git_unknown', probe: -> { StringIO.new("foo: [bar\n") },
      diag: diag.call('probe=psych_syntax', 'add=git_error cause=unknown') },
    { name: 'missing_metadata_git_missing', probe: -> { StringIO.new("{}\n") },
      cause: missing, diag: diag.call('probe=false_metadata', 'add=git_error cause=missing_path') },
    { name: 'cdn_unknown', probe: -> { StringIO.new(valid_yaml) },
      diag: diag.call('add=cdn_error cause=unknown') },
  ]
  scenarios.each do |scenario|
    inner = Pod::Informative.new("synthetic add failed #{sentinel}")
    fake = Object.new
    fake.define_singleton_method(:run) do
      if scenario[:success]
        Dir.mkdir(File.join(dir, 'trunk'))
        File.write(File.join(dir, 'trunk', 'CocoaPods-version.yml'), valid_yaml)
      else
        raise inner, cause: scenario[:cause]
      end
    end
    [Pod::Command::Repo::Add, Pod::Command::Repo::AddCDN].each do |klass|
      klass.define_singleton_method(:parse) { |*_args| fake }
    end
    OpenURI.define_singleton_method(:open_uri) do |*_args, **_kwargs|
      scenario.fetch(:probe).call
    end
    original_stderr = $stderr
    captured = StringIO.new
    $stderr = captured
    failure = nil
    result = nil
    begin
      result = manager.create_source_with_url(trunk_url)
    rescue Pod::Informative => failure
    ensure
      $stderr = original_stderr
    end
    if scenario[:success]
      raise failure if failure
      raise "trunk diagnostics failed: #{scenario[:name]}" unless result.is_a?(Pod::TrunkSource)
      raise "trunk diagnostics failed: #{scenario[:name]}" unless result.name == 'trunk'
    else
      raise "trunk diagnostics failed: #{scenario[:name]}" if failure.nil?
      raise "trunk diagnostics failed: #{scenario[:name]}" unless failure.cause.equal?(inner)
    end
    raise "trunk diagnostics failed: #{scenario[:name]} stderr mismatch" unless captured.string == scenario[:diag]
  end
end

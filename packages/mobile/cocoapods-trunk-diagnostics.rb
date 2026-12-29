# frozen_string_literal: true
# CI-only diagnostics for `pod install` via RUBYOPT (build-mobile.yml); see the
# 2026-12-13 incident entry. Fixed stderr labels only; failures pass through.
if File.basename($PROGRAM_NAME) == 'pod'
  probe_reported = false

  TracePoint.new(:rescue) do |event|
    next unless event.method_id == :cdn_url? || event.method_id == :create_source_with_url
    next unless event.defined_class&.name == 'Pod::Source::Manager'

    bind = event.binding
    next unless bind&.local_variable_defined?(:url)
    next unless bind.local_variable_get(:url) == Pod::TrunkSource::TRUNK_REPO_URL

    exception = event.raised_exception
    if event.method_id == :cdn_url?
      probe_reported = true
      label = case exception
              when OpenURI::HTTPError
                io = exception.io
                raw = io.status.first if io.respond_to?(:status) && io.status.is_a?(Array)
                raw.is_a?(String) && raw.match?(/\A[1-5][0-9]{2}\z/) ? "probe=http status=#{raw}" : 'probe=http'
              when SocketError then 'probe=socket_error'
              when Psych::SyntaxError then 'probe=psych_syntax'
              else 'probe=unknown'
              end
      $stderr.write("[cocoapods-trunk-diag] #{label}\n")
    else
      next unless bind.local_variable_defined?(:is_cdn)

      cause = case exception.cause
              when Errno::EACCES, Errno::EPERM then 'permission_denied'
              when Errno::ENOSPC then 'disk_full'
              when Errno::ENOENT then 'missing_path'
              when SystemCallError then 'other_syscall'
              else 'unknown'
              end
      path = bind.local_variable_get(:is_cdn) ? 'cdn' : 'git'
      $stderr.write("[cocoapods-trunk-diag] probe=false_metadata\n") if path == 'git' && !probe_reported
      probe_reported = false
      $stderr.write("[cocoapods-trunk-diag] add=#{path}_error cause=#{cause}\n")
    end
  end.enable
end

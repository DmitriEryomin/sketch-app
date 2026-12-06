$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

foreach ($name in @(
    'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE',
    'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'
)) {
    if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name))) {
        throw "Missing $name in the windows-release environment."
    }
}

$version = $env:SKETCH_RELEASE_VERSION
if ($version -cnotmatch '^0\.1\.(0|[1-9][0-9]*)$') {
    throw 'Missing a valid desktop release version.'
}

$target = 'x86_64-pc-windows-msvc'
$work = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'sketch-windows-signing')
try {
    $metadataPath = Join-Path $work.FullName 'metadata.json'
    @{
        Endpoint = $env:AZURE_SIGNING_ENDPOINT
        CodeSigningAccountName = $env:AZURE_SIGNING_ACCOUNT
        CertificateProfileName = $env:AZURE_SIGNING_PROFILE
    } | ConvertTo-Json | Set-Content -LiteralPath $metadataPath -Encoding utf8NoBOM

    $configPath = Join-Path $work.FullName 'tauri-release.json'
    @{
        version = $version
        bundle = @{
            createUpdaterArtifacts = $true
            windows = @{
                nsis = @{ installMode = 'currentUser' }
                signCommand = @{
                    cmd = (Get-Command winapp.exe -CommandType Application).Source
                    args = @('az-sign', '%1', '--metadata-file', $metadataPath)
                }
            }
        }
    } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM

    npm run tauri -- build --ci --target $target --bundles nsis --config $configPath -- --locked

    $installer = Join-Path "src-tauri/target/$target/release/bundle/nsis" "Sketch_${version}_x64-setup.exe"
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
        throw "The NSIS installer needs a valid, timestamped Authenticode signature. $($signature.StatusMessage)"
    }

    $installPath = Join-Path $work.FullName 'installed'
    $process = Start-Process -FilePath (Resolve-Path -LiteralPath $installer).Path `
        -ArgumentList "/S /D=$installPath" -Wait -PassThru
    if ($process.ExitCode -ne 0) {
        throw "NSIS installation check failed with exit code $($process.ExitCode)."
    }
    $app = Join-Path $installPath 'sketch-app.exe'
    $signature = Get-AuthenticodeSignature -LiteralPath $app
    if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
        throw "The installed app needs a valid, timestamped Authenticode signature. $($signature.StatusMessage)"
    }

    $assets = New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'sketch-release')
    $installerName = 'Sketch-windows-x64-setup.exe'
    Copy-Item -LiteralPath $installer -Destination (Join-Path $assets.FullName $installerName)
    Copy-Item -LiteralPath "$installer.sig" -Destination (Join-Path $assets.FullName "$installerName.sig")

    $checksums = foreach ($file in @($installerName, "$installerName.sig")) {
        $hash = Get-FileHash -LiteralPath (Join-Path $assets.FullName $file) -Algorithm SHA256
        "$($hash.Hash.ToLowerInvariant())  $file"
    }
    [IO.File]::WriteAllText(
        (Join-Path $assets.FullName 'SHA256SUMS'),
        ($checksums -join "`n") + "`n"
    )
} finally {
    Remove-Item -LiteralPath $work.FullName -Recurse -Force
}

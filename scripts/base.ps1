$ErrorActionPreference = 'Stop'
$release = Get-Content release.json -Raw | ConvertFrom-Json
$version = $release.version
$uri = "https://github.com/1dustindavis/gorilla/releases/download/v$version/gorilla-$version.msix"
Invoke-WebRequest -Uri $uri -OutFile input.msix
if ((Get-FileHash input.msix).Hash -ne $release.sha256) { throw "Release hash mismatch" }
& "$PSScriptRoot/signature.ps1" input.msix
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\makeappx.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1
if (!$sdk) { throw "Missing Windows SDK" }
$sdk.DirectoryName >> $env:GITHUB_PATH
go build -trimpath -o customizer.exe .
if ($LASTEXITCODE) { throw "Build failed" }

# Only for disposable hosted Windows runners. Never request Azure credentials.
$ErrorActionPreference = 'Stop'
$subject = 'CN=Dustin Davis, O=Dustin Davis, L=Walnut Creek, S=ca, C=US'
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable
$thumb = $cert.Thumbprint
$identity = '133b2116-358b-42fb-8bc8-35009cc5d5af'
try {
    Export-Certificate -Cert $cert -FilePath test.cer | Out-Null
    Import-Certificate -FilePath test.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople | Out-Null
    $base = Get-Content release.json -Raw | ConvertFrom-Json
    Add-AppxPackage -Path (Resolve-Path input.msix)
    foreach ($rev in 1,2) {
        $name = "Example Catalog $rev"
        $options = @('--name',$name,'--revision',"$rev",'--icon','sample.png')
        ./customizer.exe customize @options
        if ($LASTEXITCODE) { throw 'Packaging failed' }
        signtool.exe sign /fd SHA256 /sha1 $thumb output.msix
        if ($LASTEXITCODE) { throw 'Test signing failed' }
        ./customizer.exe verify @options
        if ($LASTEXITCODE) { throw 'Unexpected payload change' }
        Add-AppxPackage -Path (Resolve-Path output.msix) -ForceApplicationShutdown
        $app = Get-AppxPackage -Name $identity
        if ("$($app.Version)" -ne "$($base.version).$rev") { throw 'Incorrect version' }
        $id = "$($app.PackageFamilyName)!App"
        for ($i=0; $i -lt 30; $i++) {
            if (Get-StartApps | Where-Object { $_.AppID -eq $id -and $_.Name -eq $name }) { break }
            Start-Sleep 1
        }
        if ($i -eq 30) { throw 'Start menu name not updated' }
        if (!(Test-Path "$env:LOCALAPPDATA\Microsoft\WindowsApps\gorilla.exe")) { throw 'Execution alias missing' }
        (Get-Service gorilla).WaitForStatus('Running',[TimeSpan]::FromSeconds(30))
        Start-Process explorer.exe "shell:AppsFolder\$id"
        for ($i=0; $i -lt 30; $i++) {
            if (Get-Process Gorilla.UI.App -ErrorAction SilentlyContinue | Where-Object MainWindowTitle -eq $name) { break }
            Start-Sleep 1
        }
        if ($i -eq 30) { throw 'Window title mismatch' }
    }
} finally {
    Get-AppxPackage -Name $identity | Remove-AppxPackage -ErrorAction Continue
    Remove-Item "Cert:\CurrentUser\My\$thumb" -DeleteKey
    Remove-Item "Cert:\LocalMachine\TrustedPeople\$thumb" -ErrorAction Continue
}

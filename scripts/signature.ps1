param([string]$Path)
$ErrorActionPreference = 'Stop'
$sig = Get-AuthenticodeSignature $Path
$subject = 'CN=Dustin Davis, O=Dustin Davis, L=Walnut Creek, S=ca, C=US'
if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cne $subject) {
    throw "Invalid package signature or publisher"
}

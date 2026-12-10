[CmdletBinding()]
param(
    [switch] $CreateVirtualUser,
    [string] $StockPackage,
    [switch] $CrmDryRun,
    [switch] $ScheduledDryRun,
    [string] $SearchQuery
)

$ErrorActionPreference = 'Stop'
$VerbosePreference = 'SilentlyContinue'
$DebugPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$botID = '6b159498d7ad5107333bc747'
$vault = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'BigCarCRM\Chatfuel'
$tokenFile = Join-Path $vault "$botID.dpapi"
$identityFile = Join-Path $vault "$botID.identity.dpapi"

function Invoke-Chatfuel([string] $Query, [Security.SecureString] $Secret) {
    $secretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secret)
    try {
        $bearer = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($secretPointer)
        $body = @{ query = $Query; variables = @{ botID = $botID } } | ConvertTo-Json -Compress
        $result = Invoke-RestMethod -Uri 'https://panel.chatfuel.com/graphql' -Method Post -Headers @{
            Authorization = "Bearer $bearer"
        } -ContentType 'application/json' -Body $body -TimeoutSec 20 -MaximumRedirection 0
        if ($result.errors -or -not $result.data) { throw 'Chatfuel rejected the operation.' }
        return $result.data
    } catch {
        throw 'Chatfuel request failed. No response details were logged.'
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secretPointer)
        Remove-Variable bearer,result -ErrorAction SilentlyContinue
    }
}

try {
    if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'Windows DPAPI is required.' }
    if ($ScheduledDryRun -and ($CreateVirtualUser -or $StockPackage -or $CrmDryRun -or $SearchQuery)) {
        throw 'Scheduled dry runs are read-only and return counts only.'
    }

    if ($CreateVirtualUser) {
        if (Test-Path -LiteralPath $tokenFile) { throw 'A token is already stored. Run without -CreateVirtualUser to test it.' }
        [void][IO.Directory]::CreateDirectory($vault)
        $cliSecret = Read-Host 'Chatfuel Admin CLI Token' -AsSecureString
        try {
            $existing = Invoke-Chatfuel @'
query ExistingVirtualUsers($botID: BotID!) {
  bot(id: $botID) { id members { id user { name accountType } } }
}
'@ $cliSecret
            if ($existing.bot.id -ne $botID) { throw 'Chatfuel returned a different bot.' }
            if ($existing.bot.members | Where-Object { $_.user.name -eq 'Big Car CRM Catalog Preview' }) {
                throw 'A user with this name already exists. Check Chatfuel Teammates before retrying.'
            }
            $created = (Invoke-Chatfuel @'
mutation CreateVirtualUser($botID: BotID!) {
  createVirtualUser(botID: $botID, name: "Big Car CRM Catalog Preview",
    role: { roleType: Editor, botPermissions: [] }) {
    member { id role { roleTypeV2 } }
    authToken
  }
}
'@ $cliSecret).createVirtualUser
            if (-not $created.authToken -or $created.member.role.roleTypeV2 -ne 'Editor') {
                throw 'Chatfuel did not return an Editor credential. Review Teammates before retrying.'
            }
            $virtualSecret = ConvertTo-SecureString -String $created.authToken -AsPlainText -Force
            $encrypted = ConvertFrom-SecureString -SecureString $virtualSecret
            $file = [IO.File]::Open($tokenFile, [IO.FileMode]::CreateNew)
            try {
                $bytes = [Text.Encoding]::ASCII.GetBytes($encrypted)
                $file.Write($bytes, 0, $bytes.Length)
                $file.Flush($true)
            } finally {
                $file.Dispose()
            }
            Write-Output 'Editor Virtual User created. Token saved with Windows DPAPI.'
        } finally {
            $cliSecret.Dispose()
            Remove-Variable created,encrypted -ErrorAction SilentlyContinue
        }
    } else {
        if (-not (Test-Path -LiteralPath $tokenFile)) { throw 'No local token. Run with -CreateVirtualUser first.' }
        $virtualSecret = ConvertTo-SecureString -String ([IO.File]::ReadAllText($tokenFile))
    }

    $catalog = (Invoke-Chatfuel @'
query ReadCatalog($botID: BotID!) {
  bot(id: $botID) {
    id
    goodsCatalog {
      __typename
      ... on GoodsProduct { id title description isAvailable price { amount currency } images { id } }
    }
  }
}
'@ $virtualSecret).bot
    if ($catalog.id -ne $botID -or $null -eq $catalog.goodsCatalog) { throw 'Catalog response could not be verified.' }
    $products = @($catalog.goodsCatalog | Where-Object { $_.__typename -eq 'GoodsProduct' }).Count
    Write-Output "Catalog read OK. Products: $products."

    if ($StockPackage -or $CrmDryRun -or $ScheduledDryRun) {
        if ($CrmDryRun -and $StockPackage) { throw 'Choose a local package or the approved CRM reader.' }
        $packagePath = if ($ScheduledDryRun) { '--scheduled-crm' }
          elseif ($CrmDryRun) { '--crm' }
          else { (Resolve-Path -LiteralPath $StockPackage).ProviderPath }
        if (-not (Test-Path -LiteralPath $identityFile)) {
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try {
                $randomBytes = New-Object byte[] 32
                $rng.GetBytes($randomBytes)
                $newIdentity = ConvertTo-SecureString ([Convert]::ToBase64String($randomBytes)) -AsPlainText -Force
                $protectedIdentity = ConvertFrom-SecureString -SecureString $newIdentity
                $identityStream = [IO.File]::Open($identityFile, [IO.FileMode]::CreateNew)
                try {
                    $identityBytes = [Text.Encoding]::ASCII.GetBytes($protectedIdentity)
                    $identityStream.Write($identityBytes, 0, $identityBytes.Length)
                } finally {
                    $identityStream.Dispose()
                }
            } finally {
                if ($newIdentity) { $newIdentity.Dispose() }
                if ($randomBytes) { [Array]::Clear($randomBytes, 0, $randomBytes.Length) }
                $rng.Dispose()
            }
        }
        $identity = ConvertTo-SecureString -String ([IO.File]::ReadAllText($identityFile))
        $identityPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($identity)
        $previousEncoding = $OutputEncoding
        try {
            $OutputEncoding = New-Object Text.UTF8Encoding($false)
            $inputJson = @{
                botID = $botID
                catalog = @($catalog.goodsCatalog)
                identitySecret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($identityPointer)
            } | ConvertTo-Json -Compress -Depth 12
            $planArgs = @($packagePath)
            if ($SearchQuery) { $planArgs += $SearchQuery }
            $inputJson | & node (Join-Path $PSScriptRoot 'chatfuel-catalog-plan.mjs') @planArgs
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        } finally {
            $OutputEncoding = $previousEncoding
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($identityPointer)
            $identity.Dispose()
            Remove-Variable inputJson -ErrorAction SilentlyContinue
        }
    }
} catch {
    [Console]::Error.WriteLine('Chatfuel setup or Catalog read failed. Check the local credential, bot permissions and Teammates before retrying.')
    exit 1
} finally {
    if ($virtualSecret) { $virtualSecret.Dispose() }
}

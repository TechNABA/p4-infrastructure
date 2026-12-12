# Le schede dell'agente di deploy di VS-CONTROL per questo repo (istanza p4: vs-controlboard, ops/deploy/README.md, "Il Worker di
# p4-infrastructure"). Stesso formato di ops/deploy/servizi.psd1 di vs-controlboard; si leggono come dati dal commit firmato da
# installare. Le chiavi '@nome' sono in C:\ProgramData\vs-deploy\p4\parametri.psd1 (modello: ops/deploy/parametri-p4.example.psd1).
@{
    Servizi = @(
        @{
            Nome      = 'worker'
            Dove      = 'vs-control'
            Percorsi  = @('worker.js', 'wrangler.jsonc', 'deploy/pubblica-worker.ps1')
            Comando   = 'deploy/pubblica-worker.ps1'
            Argomenti = @{ Node = '@node'; Wrangler = '@wrangler'; TokenFile = '@cloudflareToken'; Account = '@cloudflareAccount' }
            Ripresa   = 'libero'
        }
    )
}

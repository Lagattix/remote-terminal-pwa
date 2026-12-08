# Pocket Terminal

PowerShell interattivo sul telefono, con una PWA installabile e un piccolo server sul tuo PC Windows. La sessione conserva cartella corrente e variabili finché resta collegata; supporta input in tempo reale, ridimensionamento del terminale e tasti rapidi per telefono.

- **App:** https://lagattix.github.io/remote-terminal-pwa/
- **Sorgente:** https://github.com/Lagattix/remote-terminal-pwa

GitHub Pages ospita l'interfaccia. Il terminale viene eseguito dal tuo PC: deve essere acceso, connesso a Internet e con il programma di avvio in esecuzione.

## Avvio dal PC

Servono Windows 10 versione 1809 o successiva, Node.js 22+ e `cloudflared`. Su questo PC Node.js e cloudflared sono già disponibili; per un altro PC puoi installarli da [nodejs.org](https://nodejs.org/) e dalla [guida Cloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).

1. Scarica o clona il repository in una cartella del PC da controllare.
2. Fai doppio clic su **Avvia-Terminale.cmd**. Al primo avvio vengono installate le dipendenze del progetto.
3. Lascia aperta la finestra: mostra l'**indirizzo del PC** `https://…trycloudflare.com` e la **chiave di accesso**.
4. Sul telefono apri l'app GitHub Pages, incolla l'indirizzo e la chiave, quindi connettiti. Puoi anche aprire direttamente l'indirizzo del PC, che serve la stessa app.
5. Per spegnere l'accesso remoto, premi **Invio** nella finestra di avvio. Il programma chiude il server e il tunnel che ha avviato.

Il tunnel rapido Cloudflare ha un indirizzo temporaneo, che cambia a ogni avvio. Quando cambia, aggiorna l'indirizzo nella PWA. Per un indirizzo stabile configura un [tunnel gestito](https://developers.cloudflare.com/tunnel/get-started/) sul tuo dominio e punta il servizio a `http://127.0.0.1:8787`.

## Installazione sul telefono

**Android / Chrome:** usa il pulsante di installazione dell'app, quando disponibile, oppure il menu del browser → **Installa app / Aggiungi a schermata Home**.

**iPhone / Safari:** apri l'app, tocca **Condividi** → **Aggiungi alla schermata Home**.

L'interfaccia può aprirsi anche senza rete, ma per collegarsi al terminale servono una connessione attiva e il PC acceso. Disconnessione, chiusura della sessione o arresto del server terminano la shell. Ricollegandoti viene creata una nuova shell; le sessioni non persistono in background.

## Chiave e accesso

Al primo avvio il server genera una chiave casuale e la salva in `.local/access-key`, escluso da Git e protetto con i permessi dell'utente Windows. La chiave viene mostrata dalla finestra di avvio sul PC, non è inclusa nella PWA e non va caricata su GitHub. L'app non conserva la chiave per gli accessi successivi.

Chi dispone della chiave e dell'indirizzo può eseguire comandi con i permessi dell'utente Windows che avvia il programma. Avvialo come utente normale. Il server ascolta su localhost, il collegamento esterno usa HTTPS/WSS e l'accesso richiede autenticazione prima di creare una shell. Le sessioni scadono dopo 8 ore e i tentativi di accesso sono limitati; **Esci** revoca la sessione corrente.

Per cambiare la chiave, arresta il programma, elimina solo `.local/access-key` e riavvia: verrà generata una nuova chiave. L'arresto del server invalida tutte le sessioni. Per uso continuativo puoi aggiungere un controllo di identità al tunnel; una pagina di login esterna può richiedere di aprire direttamente l'app sul dominio del tunnel anziché da GitHub Pages.

## Avvio manuale / sviluppo

```powershell
npm ci
$env:REMOTE_TERMINAL_ORIGINS = 'https://lagattix.github.io'
npm start
```

Apri `http://127.0.0.1:8787` sul PC. Per leggere la chiave solo nella tua console:

```powershell
Get-Content .\.local\access-key
```

In una seconda console, per l'accesso dal telefono:

```powershell
cloudflared tunnel --url http://127.0.0.1:8787
```

È possibile impostare `REMOTE_TERMINAL_KEY` con una chiave casuale lunga almeno 32 caratteri: in tal caso prevale sul file locale. `REMOTE_TERMINAL_PORT` cambia la porta; il launcher usa la stessa porta per il tunnel. `REMOTE_TERMINAL_ORIGINS` contiene gli origin HTTPS autorizzati, separati da virgole, senza percorsi. Non inserire chiavi nei comandi condivisi o nel repository.

```powershell
npm test
npm run build
```

La build crea `dist/` con l'interfaccia statica e le librerie del terminale. Nessuna chiave, output del terminale o file `.local/` deve essere incluso nella pubblicazione. Il service worker memorizza solo i file dell'app, non richieste di accesso o contenuti del terminale.

## Problemi comuni

- **Porta già occupata:** chiudi una precedente istanza; il launcher non riutilizza un server che non ha avviato.
- **PC non raggiungibile:** verifica che la finestra di avvio sia aperta e che l'indirizzo del tunnel sia quello corrente. Il PC in sospensione interrompe l'accesso.
- **Nome DNS inesistente / ENOTFOUND:** il dominio temporaneo può impiegare qualche secondo a diventare raggiungibile. Alcuni DNS di rete non risolvono i domini `trycloudflare.com`: prova dal telefono su rete mobile o con DNS sicuro nel browser. Il launcher segnala quando non riesce a verificare HTTPS dal PC; non modifica le impostazioni DNS di Windows. La verifica tecnica opzionale `node scripts/check-remote.js --secure-dns` usa DNS-over-HTTPS solo nel processo di test, mantenendo la verifica dei certificati TLS.
- **Cloudflared mancante:** installalo e riapri la finestra. Il launcher cerca anche nella cartella standard di Windows.
- **Chiave rifiutata:** copia la chiave completa dalla finestra del PC. Dopo troppi tentativi, attendi prima di riprovare.
- **Diagnostica:** i log di avvio sono in `.local/`; non pubblicarli senza averne controllato il contenuto.

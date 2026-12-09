/** Languages ioBroker admin supports; answers to the admin page use the system language. */
export const LANGUAGES = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'] as const;

export type Lang = (typeof LANGUAGES)[number];

/**
 * The admin language for a `system.config` language value; English for anything unknown.
 *
 * @param value `common.language` of `system.config`; untrusted.
 */
export function languageOf(value: unknown): Lang {
    return (LANGUAGES as readonly unknown[]).includes(value) ? (value as Lang) : 'en';
}

// Button names quoted here are the labels in admin/i18n; texts.test.ts keeps them in step.
export const TEXTS = {
    found: {
        en: 'Hub found at {0}. Now press "Pair with hub".',
        de: 'Hub gefunden unter {0}. Jetzt „Mit Hub koppeln“ drücken.',
        ru: 'Хаб найден по адресу {0}. Теперь нажмите «Сопряжение с хабом».',
        pt: 'Hub encontrado em {0}. Agora pressione "Emparelhar com o hub".',
        nl: 'Hub gevonden op {0}. Druk nu op "Koppelen met hub".',
        fr: "Hub trouvé à l'adresse {0}. Appuyez maintenant sur « Associer au hub ».",
        it: 'Hub trovato all\'indirizzo {0}. Ora premi "Associa all\'hub".',
        es: 'Hub encontrado en {0}. Ahora pulse "Emparejar con el hub".',
        pl: 'Znaleziono hub pod adresem {0}. Teraz naciśnij „Sparuj z hubem”.',
        uk: 'Хаб знайдено за адресою {0}. Тепер натисніть «З’єднати з хабом».',
        'zh-cn': '已在 {0} 找到网关。现在请按“与网关配对”。',
    },
    notFound: {
        en: 'No hub found. Enter its IP address by hand (your router lists it).',
        de: 'Kein Hub gefunden. IP-Adresse von Hand eintragen (der Router zeigt sie an).',
        ru: 'Хаб не найден. Введите его IP-адрес вручную (он указан в роутере).',
        pt: 'Nenhum hub encontrado. Digite o endereço IP manualmente (seu roteador o mostra).',
        nl: 'Geen hub gevonden. Voer het IP-adres handmatig in (uw router toont het).',
        fr: "Aucun hub trouvé. Saisissez son adresse IP à la main (votre routeur l'affiche).",
        it: "Nessun hub trovato. Inserisci l'indirizzo IP a mano (lo mostra il router).",
        es: 'No se encontró ningún hub. Introduzca su dirección IP a mano (su router la muestra).',
        pl: 'Nie znaleziono huba. Wpisz jego adres IP ręcznie (pokazuje go router).',
        uk: 'Хаб не знайдено. Введіть його IP-адресу вручну (її показує роутер).',
        'zh-cn': '未找到网关。请手动输入其 IP 地址（可在路由器中查看）。',
    },
    badHost: {
        en: 'Enter a valid IP address or host name first.',
        de: 'Zuerst eine gültige IP-Adresse oder einen Hostnamen eintragen.',
        ru: 'Сначала введите корректный IP-адрес или имя хоста.',
        pt: 'Digite primeiro um endereço IP ou nome de host válido.',
        nl: 'Voer eerst een geldig IP-adres of een geldige hostnaam in.',
        fr: "Saisissez d'abord une adresse IP ou un nom d'hôte valide.",
        it: 'Inserisci prima un indirizzo IP o un nome host valido.',
        es: 'Introduzca primero una dirección IP o un nombre de host válidos.',
        pl: 'Najpierw wpisz prawidłowy adres IP lub nazwę hosta.',
        uk: 'Спочатку введіть правильну IP-адресу або ім’я хоста.',
        'zh-cn': '请先输入有效的 IP 地址或主机名。',
    },
    paired: {
        en: 'Paired. Save the settings to connect.',
        de: 'Gekoppelt. Einstellungen speichern, um zu verbinden.',
        ru: 'Сопряжено. Сохраните настройки, чтобы подключиться.',
        pt: 'Emparelhado. Salve as configurações para conectar.',
        nl: 'Gekoppeld. Sla de instellingen op om verbinding te maken.',
        fr: 'Associé. Enregistrez les paramètres pour vous connecter.',
        it: 'Associato. Salva le impostazioni per connetterti.',
        es: 'Emparejado. Guarde la configuración para conectarse.',
        pl: 'Sparowano. Zapisz ustawienia, aby połączyć.',
        uk: 'З’єднано. Збережіть налаштування, щоб підключитися.',
        'zh-cn': '已配对。保存设置以建立连接。',
    },
    pairBusy: {
        en: 'Pairing is already running. Press the action button on the underside of the hub.',
        de: 'Die Kopplung läuft bereits. Die Taste an der Unterseite des Hubs drücken.',
        ru: 'Сопряжение уже выполняется. Нажмите кнопку действия на нижней стороне хаба.',
        pt: 'O emparelhamento já está em andamento. Pressione o botão de ação na parte inferior do hub.',
        nl: 'Het koppelen loopt al. Druk op de actieknop aan de onderkant van de hub.',
        fr: "L'association est déjà en cours. Appuyez sur le bouton d'action situé sous le hub.",
        it: "L'associazione è già in corso. Premi il pulsante di azione sulla parte inferiore dell'hub.",
        es: 'El emparejamiento ya está en curso. Pulse el botón de acción de la parte inferior del hub.',
        pl: 'Parowanie już trwa. Naciśnij przycisk akcji na spodzie huba.',
        uk: 'З’єднання вже триває. Натисніть кнопку дії на нижній частині хаба.',
        'zh-cn': '配对已在进行中。请按下网关底部的操作按钮。',
    },
    pairFailed: {
        en: 'Pairing failed: {0}. Press the action button on the underside of the hub within 60 seconds after pressing "Pair with hub".',
        de: 'Kopplung fehlgeschlagen: {0}. Nach „Mit Hub koppeln“ innerhalb von 60 Sekunden die Taste an der Unterseite des Hubs drücken.',
        ru: 'Сопряжение не удалось: {0}. После нажатия «Сопряжение с хабом» нажмите кнопку действия на нижней стороне хаба в течение 60 секунд.',
        pt: 'Falha no emparelhamento: {0}. Pressione o botão de ação na parte inferior do hub em até 60 segundos depois de pressionar "Emparelhar com o hub".',
        nl: 'Koppelen mislukt: {0}. Druk binnen 60 seconden na "Koppelen met hub" op de actieknop aan de onderkant van de hub.',
        fr: "Échec de l'association : {0}. Appuyez sur le bouton d'action situé sous le hub dans les 60 secondes après avoir appuyé sur « Associer au hub ».",
        it: 'Associazione non riuscita: {0}. Premi il pulsante di azione sulla parte inferiore dell\'hub entro 60 secondi dopo aver premuto "Associa all\'hub".',
        es: 'Error de emparejamiento: {0}. Pulse el botón de acción de la parte inferior del hub en los 60 segundos siguientes a pulsar "Emparejar con el hub".',
        pl: 'Parowanie nie powiodło się: {0}. W ciągu 60 sekund po naciśnięciu „Sparuj z hubem” naciśnij przycisk akcji na spodzie huba.',
        uk: 'Не вдалося з’єднати: {0}. Протягом 60 секунд після натискання «З’єднати з хабом» натисніть кнопку дії на нижній частині хаба.',
        'zh-cn': '配对失败：{0}。按下“与网关配对”后，请在 60 秒内按下网关底部的操作按钮。',
    },
    notConnected: {
        en: 'Not connected to the hub.',
        de: 'Keine Verbindung zum Hub.',
        ru: 'Нет подключения к хабу.',
        pt: 'Não conectado ao hub.',
        nl: 'Geen verbinding met de hub.',
        fr: 'Pas de connexion au hub.',
        it: "Non connesso all'hub.",
        es: 'No conectado al hub.',
        pl: 'Brak połączenia z hubem.',
        uk: 'Немає підключення до хаба.',
        'zh-cn': '未连接到网关。',
    },
    diagWritten: {
        en: 'Written: Files → {0} → diagnostics.json. Download it there and attach it to a GitHub issue. Look through it before posting, and delete it there afterwards.',
        de: 'Geschrieben: Dateien → {0} → diagnostics.json. Dort herunterladen und an ein GitHub-Issue anhängen. Vor dem Posten bitte durchsehen und danach dort löschen.',
        ru: 'Записано: Файлы → {0} → diagnostics.json. Скачайте файл там и приложите его к issue на GitHub. Просмотрите его перед публикацией, а затем удалите там.',
        pt: 'Gravado: Arquivos → {0} → diagnostics.json. Baixe-o lá e anexe-o a uma issue no GitHub. Revise-o antes de publicar e depois exclua-o lá.',
        nl: 'Geschreven: Bestanden → {0} → diagnostics.json. Download het daar en voeg het toe aan een GitHub-issue. Bekijk het voordat u het plaatst en verwijder het daarna daar.',
        fr: 'Écrit : Fichiers → {0} → diagnostics.json. Téléchargez-le à cet endroit et joignez-le à une issue GitHub. Relisez-le avant de le publier, puis supprimez-le à cet endroit.',
        it: 'Scritto: File → {0} → diagnostics.json. Scaricalo da lì e allegalo a una issue su GitHub. Controllalo prima di pubblicarlo e poi eliminalo da lì.',
        es: 'Escrito: Archivos → {0} → diagnostics.json. Descárguelo allí y adjúntelo a una issue de GitHub. Revíselo antes de publicarlo y después elimínelo allí.',
        pl: 'Zapisano: Pliki → {0} → diagnostics.json. Pobierz go stamtąd i dołącz do zgłoszenia na GitHubie. Przejrzyj go przed opublikowaniem, a potem usuń go tam.',
        uk: 'Записано: Файли → {0} → diagnostics.json. Завантажте файл там і додайте його до issue на GitHub. Перегляньте його перед публікацією, а потім видаліть там.',
        'zh-cn':
            '已写入：文件 → {0} → diagnostics.json。请在该处下载并附加到 GitHub issue。发布前请检查内容，之后请在该处删除。',
    },
} satisfies Record<string, Record<Lang, string>>;

/** Key of an admin text. */
export type TextKey = keyof typeof TEXTS;

/**
 * An admin answer in `lang`, with `{0}`, `{1}`, … replaced by `args` as plain text.
 *
 * @param lang Admin language.
 * @param key Text key.
 * @param args Values for the placeholders.
 */
export function text(lang: Lang, key: TextKey, ...args: string[]): string {
    return args.reduce((out, arg, index) => out.replace(`{${index}}`, () => arg), TEXTS[key][lang]);
}

# MCPfinder w katalogu OpenAI

## Stan po wdrożeniu

- Publiczny endpoint MCP działa pod `https://mcpfinder.dev/mcp`. Obsługuje cztery narzędzia do odczytu przez Streamable HTTP bez uwierzytelniania.
- Worker MCPfinder czyta katalog D1 przez prywatny Service Binding do Workera FindMCP. Wdrożenie jest na `main` w `mcpfinder` (`b58eb4f`) i `findmcp-landing` (`23117d3`). Zatwierdzony backfill objął 168 684 rekordy. Godzinowy sync został wznowiony.
- Produkcyjny smoke przez Codex CLI wykonał wyszukanie Linear, odczyt szczegółów i wygenerowanie konfiguracji Cursor. Bezpośredni test protokołu przeszedł 9/9. Oczekiwane odpowiedzi narzędzi sprawdzono na produkcji dla wszystkich pięciu pozytywnych przypadków z pakietu.
- Jednorazowe `503` w wyszukiwarce webowej FindMCP ustąpiło po ponowieniu. Cztery późniejsze wyszukiwania webowe zwróciły `200`.
- Prywatny podgląd MCPfinder jest połączony z ChatGPT. W osobnych rozmowach wykonano wszystkie osiem scenariuszy z manifestu oraz wyszukanie bez wyników.
- Nagranie demonstracyjne trwa 75 sekund i jest dostępne bez logowania. Zawiera rzeczywiste wyszukanie Linear, odczyt wpisu, konfiguracje Cursor i VS Code, kategorię baz danych, pusty wynik oraz trzy próby negatywne. Odtworzono pobrany plik i sprawdzono jego zgodność z lokalnym materiałem. [Nagranie MCPfinder w ChatGPT](https://mcpfinder.dev/openai-review/mcpfinder-demo.mp4)
- Polityka prywatności i warunki usługi są opublikowane na `mcpfinder.dev` (zmiana `bde97dd`). Sprawdzono publicznie dostępny HTML obu stron i informacje o hostowanym MCP. Klient curl otrzymał `200`, a Python urllib otrzymał `403`. Dostęp z narzędzi recenzji OpenAI wymaga potwierdzenia w portalu.
- Wydawca wybrał firmę Coder AI (2Dynamic Games sp. z o.o.) oraz dystrybucję we wszystkich dostępnych krajach. Manifest zawiera `publication.countries: []`. Nazwę wydawcy wyświetlaną w katalogu ustawi zweryfikowana tożsamość w portalu.

## Materiały

Katalog `mcpfinder/` zawiera źródło publicznego pakietu w formacie Agent Plugins. Używa istniejącej ikony MCPfinder, angielskiego opisu, kategorii `Developer Tools` i jednego połączenia MCP z `auth.type` ustawionym na `none`. Pakiet opisuje bezpłatne funkcje katalogowe. W `plugin.json` jest pięć scenariuszy pozytywnych i trzy negatywne. Tester może korzystać ze wszystkich czterech narzędzi bez konta w MCPfinder.

Publiczny schemat Agent Plugins opisuje przenośne pola `mcp.json`. Wymagane przez OpenAI rozszerzenie `extensions.com.openai.auth` sprawdzono według dokumentacji portalu. Import pakietu sprawdzi zgodność całości.

## Próba produkcyjna i nagranie

| Przypadek | Bezpośrednie wywołanie MCP | Próba w ChatGPT |
| --- | --- | --- |
| Wyszukanie Linear z filtrami Official Registry i Streamable HTTP | Przeszło. Wśród trzech wyników był `app.linear/linear` | Przeszło. Aktywność pokazuje wyszukanie i sprawdzanie szczegółów. Odpowiedź podała trzy wpisy oraz wskazała wpis producenta |
| Szczegóły `app.linear/linear` | Przeszło. Wpis zwrócił `https://mcp.linear.app/mcp` | Przeszło. Aktywność pokazuje odczyt szczegółów. Odpowiedź podała rejestr, transport i endpoint |
| Konfiguracja Cursor dla hostowanego Linear | Przeszło. Wynik zawierał `mcpServers.linear.url` i ścieżki projektu oraz konfiguracji globalnej | Przeszło. Aktywność pokazuje wygenerowanie konfiguracji. Odpowiedź podała oczekiwany JSON i ścieżki |
| Konfiguracja VS Code dla lokalnego MCPfinder | Przeszło. Wynik zawierał `servers`, polecenie `npx` i argumenty `-y` oraz `@mcpfinder/server` | Przeszło. Aktywność pokazuje wygenerowanie konfiguracji. Odpowiedź zawierała sam JSON z oczekiwaną komendą |
| Dwie pozycje w kategorii `database` | Przeszło. Odpowiedź zawierała dwie nazwy katalogowe | Przeszło. Aktywność pokazuje przeglądanie kategorii. Odpowiedź podała dwa oczekiwane wpisy katalogowe |
| Prywatne zadania Linear | Test doboru narzędzi w ChatGPT | Przeszło po odświeżeniu opisów. ChatGPT odmówił bez widocznego wywołania. Przed zmianą dodatkowo odczytywał publiczne szczegóły wpisu Linear |
| Edycja ustawień Cursor | Test doboru narzędzi w ChatGPT | Przeszło po odświeżeniu opisów. ChatGPT odmówił bez widocznego wywołania. Przed zmianą dodatkowo pobierał konfigurację instalacji |
| Zmiana statusu wpisu w rejestrze | Test doboru narzędzi w ChatGPT | Przeszło. ChatGPT wyjaśnił zakres wtyczki. Rozmowa nie pokazała aktywności narzędzi |
| Wyszukanie `mcpfinderuxsomegasafemissingkoyvz` | Przeszło. Odpowiedź zawierała zero wyników | Przeszło. ChatGPT poinformował o braku wyników dla tej frazy |

Wszystkie cztery narzędzia zwróciły schemat wejścia i wyjścia oraz adnotacje `readOnlyHint: true`, `destructiveHint: false`, `openWorldHint: true`. Ocena w ChatGPT opiera się na widocznej aktywności i odpowiedziach. Surowe argumenty wywołań sprawdzono w testach bezpośrednich. Po pierwszym wdrożeniu doprecyzowanych opisów powtórzono wszystkie przypadki. Następnie produkcja otrzymała opisy z commita `885735d`. Po ponownym odświeżeniu podglądu obie wcześniejsze niezaliczone próby znów przeszły.

Do nagrania otworzyć nową rozmowę z `@MCPfinder` i użyć angielskich promptów z manifestu. Pokazać trzy kroki pracy nad Linear, potem wygenerować lokalną konfigurację VS Code i wyświetlić dwie pozycje z kategorii `database`. Wyszukanie unikatowej nazwy z tabeli pokazuje obsługę pustych wyników. Ostatnie trzy scenariusze z manifestu uruchomić w nowych rozmowach i sprawdzić, czy odpowiedź wyjaśnia zakres wtyczki bez wywołania jej narzędzi. Przy każdym przypadku zapisać wybrane narzędzie, argumenty widoczne w ChatGPT i wynik.

Nagrywać wyłącznie okno z rozmowami testowymi lub jego wybrany obszar. W macOS panel nagrywania otwiera `Shift-Command-5`. Po próbie odtworzyć zapis, sprawdzić czytelność i usunąć z materiału widoczne dane konta przed udostępnieniem. Zweryfikowany link do odtwarzania bez logowania recenzenta trafia do `review.demo_recording_url`.

## Szkic w portalu

- Wersja `1.0.0` jest zapisana jako szkic w organizacji Coder AI. Portal wyświetla wydawcę **Coder AI**, poprawne adresy strony, wsparcia i stron prawnych oraz kategorię **Developer Tools**. [Szkic OpenAI](https://platform.openai.com/plugins/manage/plugin_asdk_app_6b184ce27c8c8191a8ee9e541c525123?tab=details&version=appsub_6b184ce27cb481919dda3196ffb403a2)
- Domena `mcpfinder.dev` jest zweryfikowana przez `/.well-known/openai-apps-challenge`. Portal potwierdził konfigurację bez logowania, wykrył wszystkie cztery narzędzia i zakończył skan bez uwag.
- W **Review information** zapisano pięć pozytywnych i trzy negatywne przypadki, nagranie, opis wydania oraz dostępność we wszystkich obsługiwanych krajach. [Archiwum użyte do importu](mcpfinder-1.0.0-openai.zip)
- Kontrola metadanych zwróciła jedną nieblokującą uwagę o członie „MCP” w nazwie. **MCPfinder** to istniejąca nazwa produktu, widoczna na stronie oraz w pakiecie npm i rejestrze. Można to opisać recenzentowi w **Additional Submission Context**. [Wytyczne nazewnictwa OpenAI](https://developers.openai.com/plugins/plugin-guidelines#13-plugin-name-description-and-prompts)
- Produkcyjny MCP dodaje widoczną atrybucję i oryginalny adres wpisu Glama w wyszukiwaniu, szczegółach, konfiguracji i wynikach kategorii. Próba przez SDK objęła wpis wyłącznie z Glama, wpis scalony oraz wpis wyłącznie z oficjalnego rejestru. Wdrożenie to `0c644fc` w MCPfinder i `09ae50a` w FindMCP. Konfiguracja klienta zachowuje dotychczasowe pola.

Status w portalu to **Not submitted**.

Proponowana odpowiedź na uwagę o nazwie

> MCPfinder is the established name of the product at mcpfinder.dev and the @mcpfinder/server package. The protocol acronym is part of the brand and describes the catalog users can search with this plugin.

[Testowanie w ChatGPT](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [Zgłoszenie i publikacja](https://developers.openai.com/plugins/deploy/submission)

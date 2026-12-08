# Fixtures

`home.json` is a synthetic DIRIGERA `/v1/home` answer. Its shapes follow the TypeScript types of
[lpgera/dirigera](https://github.com/lpgera/dirigera) (MIT) and the device payloads in the tests
of [Leggin/dirigera](https://github.com/Leggin/dirigera) (MIT); names, IDs and values are
invented. The light's swapped `colorTemperatureMin`/`colorTemperatureMax` is taken from those
payloads on purpose.

Diagnostics files from testers are added here as `<model>-<firmware>.json`, already sanitized by
the adapter.

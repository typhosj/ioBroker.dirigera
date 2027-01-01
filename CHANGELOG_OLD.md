# Older changes

## 0.2.0 (2026-12-25)

- (typhosj) New option, off by default: delete the objects of a device when it is removed from the hub (#13)
- (typhosj) The settings page says where to find the diagnostics file, and the message after creating it is shorter (#12)

## 0.1.3 (2026-12-20)

- (typhosj) Every button event from the hub is written to the debug log with its full content, to find out how remotes with several buttons can be told apart (#5)

## 0.1.2 (2026-12-09)

- (typhosj) The device state `isReachable` is replaced by `unreachable` (true when the hub cannot reach the device), with the role the type detector expects; existing objects are converted on start

## 0.1.1 (2026-12-09)

- (typhosj) The hub certificate check can no longer be turned off from outside the adapter
- (typhosj) The hints in the instance settings use the full width on every screen size
- (typhosj) The instance settings and their messages are translated correctly into all eleven admin languages
- (typhosj) Hub IDs with capital letters get object IDs in lower case, so no two differ only in case

## 0.1.0 (2026-12-08)

- (typhosj) Initial release

# Provider payloads

A provider 2xx is not proof of display on a device. Herald sends text without truncating it or requesting attachment delivery. A confirmed oversize failure ends that delivery, not the receipt or the other jobs.

For ntfy, measure UTF-8 bytes: the title can reach 1024, but the body must stay below 4096. A body exactly at the server's limit can be treated as an attachment. Set `message-size-limit` to at least 4096 to avoid conversion of bodies that pass Herald's own check. A successful response does not say how the text was presented.

Bark's [APNs payload limit](https://developer.apple.com/documentation/UserNotifications/generating-a-remote-notification) applies to the complete notification, not only the body. The [provider adapter](../../worker/src/providers/http.ts) maps priority to notification levels, never to a critical alert. It does not change scheduling order.

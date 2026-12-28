package com.rmyndharis.openwa.model;

/** Use id for quick_reply, code for cta_copy, or url for cta_url. */
public record InteractiveButton(InteractiveButtonType type, String text, String id, String code, String url) {
    public static InteractiveButton reply(String text, String id) {
        return new InteractiveButton(InteractiveButtonType.QUICK_REPLY, text, id, null, null);
    }
    public static InteractiveButton copy(String text, String code) {
        return new InteractiveButton(InteractiveButtonType.CTA_COPY, text, null, code, null);
    }
    public static InteractiveButton link(String text, String url) {
        return new InteractiveButton(InteractiveButtonType.CTA_URL, text, null, null, url);
    }
}

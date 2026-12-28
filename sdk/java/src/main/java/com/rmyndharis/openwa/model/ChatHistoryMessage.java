package com.rmyndharis.openwa.model;

import java.util.List;

/**
 * A message read live from WhatsApp by {@code messages.history()}. This is the engine
 * payload (richer and differently shaped than the persisted {@link MessageRecord}).
 * Optional fields are {@code null} when absent.
 */
public record ChatHistoryMessage(
    String id,
    String from,
    String to,
    String chatId,
    String body,
    MessageType type,
    /** Unix timestamp in seconds. */
    long timestamp,
    boolean fromMe,
    boolean isGroup,
    Boolean isStatusBroadcast,
    ChatKind kind,
    /** Disappearing-messages timer on the chat, in seconds; {@code null} when the chat has none. */
    Integer ephemeralDuration,
    /** For group messages, the participant who sent it ({@code from} is the group JID). */
    String author,
    List<String> mentionedIds,
    Call call,
    Boolean isLidSender,
    String senderPhone,
    Contact contact,
    /** Status/story styling. Declared by the engine payload; this route never sets either. */
    String backgroundColor,
    Integer font,
    Media media,
    QuotedMessage quotedMessage,
    Location location,
    Order order,
    Product product,
    Poll poll,
    /** True when the sender forwarded this message rather than writing it; {@code null} otherwise. */
    Boolean isForwarded,
    /**
     * How many times the message has been forwarded; {@code null} otherwise. A sender writes it as
     * an unsigned 32-bit value, so it is a {@code Long}.
     */
    Long forwardingScore,
    /** On a copy sent beside a photo or video (in HD, for instance): the id of the message it copies. */
    String hdCopyOf,
    /** True when WhatsApp marks the message as written by a business's AI agent; {@code null} otherwise. */
    Boolean isAiGenerated) {

    /** Construct a history message without the AI agent marker. */
    public ChatHistoryMessage(
        String id, String from, String to, String chatId, String body, MessageType type,
        long timestamp, boolean fromMe, boolean isGroup, Boolean isStatusBroadcast,
        ChatKind kind, Integer ephemeralDuration, String author, List<String> mentionedIds,
        Call call, Boolean isLidSender, String senderPhone, Contact contact,
        String backgroundColor, Integer font, Media media, QuotedMessage quotedMessage,
        Location location, Order order, Product product, Poll poll, Boolean isForwarded,
        Long forwardingScore, String hdCopyOf) {
        this(id, from, to, chatId, body, type, timestamp, fromMe, isGroup, isStatusBroadcast,
            kind, ephemeralDuration, author, mentionedIds, call, isLidSender, senderPhone,
            contact, backgroundColor, font, media, quotedMessage, location, order, product, poll,
            isForwarded, forwardingScore, hdCopyOf, null);
    }

    /** Construct a history message that is no copy of another. */
    public ChatHistoryMessage(
        String id, String from, String to, String chatId, String body, MessageType type,
        long timestamp, boolean fromMe, boolean isGroup, Boolean isStatusBroadcast,
        ChatKind kind, Integer ephemeralDuration, String author, List<String> mentionedIds,
        Call call, Boolean isLidSender, String senderPhone, Contact contact,
        String backgroundColor, Integer font, Media media, QuotedMessage quotedMessage,
        Location location, Order order, Product product, Poll poll, Boolean isForwarded,
        Long forwardingScore) {
        this(id, from, to, chatId, body, type, timestamp, fromMe, isGroup, isStatusBroadcast,
            kind, ephemeralDuration, author, mentionedIds, call, isLidSender, senderPhone,
            contact, backgroundColor, font, media, quotedMessage, location, order, product, poll,
            isForwarded, forwardingScore, null);
    }

    /** Construct a history message without the forwarded marker. */
    public ChatHistoryMessage(
        String id, String from, String to, String chatId, String body, MessageType type,
        long timestamp, boolean fromMe, boolean isGroup, Boolean isStatusBroadcast,
        ChatKind kind, Integer ephemeralDuration, String author, List<String> mentionedIds,
        Call call, Boolean isLidSender, String senderPhone, Contact contact,
        String backgroundColor, Integer font, Media media, QuotedMessage quotedMessage,
        Location location, Order order, Product product, Poll poll) {
        this(id, from, to, chatId, body, type, timestamp, fromMe, isGroup, isStatusBroadcast,
            kind, ephemeralDuration, author, mentionedIds, call, isLidSender, senderPhone,
            contact, backgroundColor, font, media, quotedMessage, location, order, product, poll,
            null, null);
    }

    /** Construct a history message without poll metadata or the forwarded marker. */
    public ChatHistoryMessage(
        String id, String from, String to, String chatId, String body, MessageType type,
        long timestamp, boolean fromMe, boolean isGroup, Boolean isStatusBroadcast,
        ChatKind kind, Integer ephemeralDuration, String author, List<String> mentionedIds,
        Call call, Boolean isLidSender, String senderPhone, Contact contact,
        String backgroundColor, Integer font, Media media, QuotedMessage quotedMessage,
        Location location, Order order, Product product) {
        this(id, from, to, chatId, body, type, timestamp, fromMe, isGroup, isStatusBroadcast,
            kind, ephemeralDuration, author, mentionedIds, call, isLidSender, senderPhone,
            contact, backgroundColor, font, media, quotedMessage, location, order, product, null,
            null, null);
    }

    public record Poll(String name, List<String> options, boolean allowMultipleAnswers) {}

    /** Attached media; {@code data} is absent when the payload was omitted (too large). */
    public record Media(String mimetype, String filename, String data, Boolean omitted, Long sizeBytes) {}

    public record QuotedMessage(String id, String body) {}

    public record Location(double latitude, double longitude, String description, String address, String url) {}

    /** Present on {@code call} messages only. */
    public record Call(Boolean video, Boolean missed) {}

    /**
     * Present on {@code order} messages only: the cart the customer placed from the business
     * catalog, plus the single-order {@code token} that resolves its line items.
     */
    public record Order(String orderId, String token) {}

    /** Present on {@code product} messages only: the catalog product shared into the chat. */
    public record Product(String productId, String title, String description, String businessOwnerJid) {}

    /**
     * Sender contact info. History carries {@code name} and {@code pushName}; the richer fields
     * are added when {@code WEBHOOK_CONTACT_DETAILS} is enabled, as on {@code message.received}.
     */
    public record Contact(
        String id,
        String number,
        String name,
        String pushName,
        String shortName,
        String type,
        Boolean isMyContact,
        Boolean isWAContact,
        Boolean isBusiness,
        Boolean isEnterprise,
        String verifiedName,
        Integer verifiedLevel,
        Boolean isBlocked,
        List<String> labels) {}
}

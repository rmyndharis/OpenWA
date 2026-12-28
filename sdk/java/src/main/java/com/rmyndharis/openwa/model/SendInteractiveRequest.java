package com.rmyndharis.openwa.model;

import java.util.List;

/** Request body for interactive buttons (Baileys only). */
public record SendInteractiveRequest(String chatId, String text, List<InteractiveButton> buttons) {}

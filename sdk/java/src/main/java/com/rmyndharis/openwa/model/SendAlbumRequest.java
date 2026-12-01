package com.rmyndharis.openwa.model;

import java.util.List;

/** Request body for sending 2 to 30 photos as one album, in order. */
public record SendAlbumRequest(String chatId, List<AlbumItem> items) {}

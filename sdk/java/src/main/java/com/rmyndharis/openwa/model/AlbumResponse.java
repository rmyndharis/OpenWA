package com.rmyndharis.openwa.model;

import java.util.List;

/**
 * The answer of an album send. {@code albumId} is what every photo of the album carries as {@code album.id};
 * {@code messages} has one entry per photo, in the order of the request.
 */
public record AlbumResponse(String albumId, List<MessageResponse> messages) {}

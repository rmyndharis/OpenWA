package com.rmyndharis.openwa.model;

import java.util.List;

/** Native catalog mutation; supply all images as base64 JPEG/PNG. */
public record CreateCatalogProductRequest(String name, double price, String currency, List<String> imagesBase64,
        String description, String retailerId, String url, String originCountryCode) {}

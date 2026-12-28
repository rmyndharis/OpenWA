package com.rmyndharis.openwa.model;

import com.google.gson.annotations.SerializedName;

public enum InteractiveButtonType {
    @SerializedName("quick_reply") QUICK_REPLY,
    @SerializedName("cta_copy") CTA_COPY,
    @SerializedName("cta_url") CTA_URL
}

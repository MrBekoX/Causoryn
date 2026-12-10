package com.shop.model;

/** Something that has a price in cents. */
public interface Priced {
    long cents();

    default boolean free() {
        return cents() == 0 && !isGift();
    }

    default boolean isGift() {
        return false;
    }
}

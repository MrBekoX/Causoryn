package com.shop.service;

public final class Rounding {
    private Rounding() {
    }

    public static long round(long cents) {
        return (cents + 5) / 10 * 10;
    }
}

package com.shop.model;

public record Money(long cents, String currency) implements Priced {
    public Money {
        if (cents < 0) {
            throw new IllegalArgumentException("negative amount");
        }
    }

    public Money plus(Money other) {
        return new Money(cents + other.cents(), currency);
    }
}

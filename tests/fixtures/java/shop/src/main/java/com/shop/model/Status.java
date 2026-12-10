package com.shop.model;

public enum Status implements Priced {
    NEW(0),
    PAID(100) {
        @Override
        public boolean isGift() {
            return true;
        }
    };

    private final long fee;

    Status(long fee) {
        this.fee = fee;
    }

    @Override
    public long cents() {
        return fee;
    }
}

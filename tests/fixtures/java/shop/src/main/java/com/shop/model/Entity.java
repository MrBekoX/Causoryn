package com.shop.model;

public abstract class Entity {
    protected final String id;

    protected Entity(String id) {
        this.id = id;
    }

    protected abstract String kind();

    protected String describe() {
        return kind() + "#" + id;
    }
}

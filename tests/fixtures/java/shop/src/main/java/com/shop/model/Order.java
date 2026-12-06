package com.shop.model;

import java.util.ArrayList;
import java.util.List;

public class Order extends Entity implements Priced, Comparable<Order> {
    private final List<Money> lines = new ArrayList<>();
    private Status status = Status.NEW;

    public Order(String id) {
        super(id);
    }

    public Order() {
        this("anonymous");
    }

    public void add(Money line) {
        lines.add(line);
    }

    @Override
    public long cents() {
        long total = 0;
        for (Money line : lines) {
            total += line.cents();
        }
        return total + status.cents();
    }

    @Override
    protected String kind() {
        return "order";
    }

    public String label() {
        return describe() + "/" + status.name();
    }

    @Override
    public int compareTo(Order other) {
        return Long.compare(cents(), other.cents());
    }

    public static class Line {
        private final Money amount;

        Line(Money amount) {
            this.amount = amount;
        }

        public long cents() {
            return amount.cents();
        }
    }
}

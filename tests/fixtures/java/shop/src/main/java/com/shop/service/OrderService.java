package com.shop.service;

import static com.shop.service.Rounding.round;

import com.shop.model.*;
import org.slf4j.Logger;

public class OrderService {
    private final Logger log;
    private final OrderRepository repository;

    public OrderService(Logger log, OrderRepository repository) {
        this.log = log;
        this.repository = repository;
    }

    public long total(String id) {
        Order order = repository.find(id);
        log.info("total requested");
        if (order == null || order.free()) {
            return 0;
        }
        return round(order.cents());
    }

    public Order open(String id, Money first) {
        Order order = new Order(id);
        order.add(first);
        repository.save(order);
        return order;
    }

    public long totalOf(Order order) {
        return round(order.cents()) + audit(order);
    }

    private long audit(Order order) {
        return order.label().length();
    }
}

package com.shop.service;

import com.shop.model.Order;

public interface OrderRepository {
    Order find(String id);

    void save(Order order);
}

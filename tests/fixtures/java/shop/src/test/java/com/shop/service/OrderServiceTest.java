package com.shop.service;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.shop.model.Money;
import com.shop.model.Order;
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;

class OrderServiceTest {
    private OrderService service;

    private Order sample() {
        Order order = new Order("o-1");
        order.add(new Money(100, "EUR"));
        return order;
    }

    @Test
    void totalIsRounded() {
        assertEquals(100, service.totalOf(sample()));
    }

    @Test
    @Disabled
    void totalIsRounded(String id) {
        assertEquals(0, service.total(id));
    }

    @Nested
    class Opening {
        @Test
        void opensAnOrder() {
            service.open("o-2", new Money(1, "EUR"));
        }
    }
}

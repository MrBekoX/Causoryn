package com.shop.web;

import com.shop.model.Money;
import com.shop.service.OrderService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    private final OrderService service;

    public OrderController(OrderService service) {
        this.service = service;
    }

    @GetMapping("/{id}/total")
    public long total(String id) {
        return service.total(id);
    }

    @PostMapping
    public void open(String id, Money first) {
        service.open(id, first);
    }
}

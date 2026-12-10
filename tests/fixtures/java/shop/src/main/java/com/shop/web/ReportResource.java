package com.shop.web;

import com.shop.service.OrderService;
import jakarta.ws.rs.GET;
import jakarta.ws.rs.Path;

@Path("/reports")
public class ReportResource {
    private final OrderService service;

    public ReportResource(OrderService service) {
        this.service = service;
    }

    @GET
    @Path("/{id}")
    public long report(String id) {
        return service.total(id);
    }
}

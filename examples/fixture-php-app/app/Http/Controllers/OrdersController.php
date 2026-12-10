<?php

namespace App\Http\Controllers;

use App\Services\OrdersService;

class OrdersController
{
    public function __construct(private OrdersService $service)
    {
    }

    public function index(): array
    {
        return $this->service->list();
    }

    public function store(string $item): string
    {
        return $this->service->create($item);
    }
}

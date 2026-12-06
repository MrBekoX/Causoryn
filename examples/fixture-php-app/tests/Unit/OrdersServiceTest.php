<?php

namespace Tests\Unit;

use App\Repositories\OrderRepository;
use App\Services\OrdersService;
use PHPUnit\Framework\TestCase;

class OrdersServiceTest extends TestCase
{
    public function testCreateStoresTheItem(): void
    {
        $service = new OrdersService(new OrderRepository());
        $this->assertSame('book', $service->create('book'));
    }

    public function testListReturnsWhatWasCreated(): void
    {
        $service = new OrdersService(new OrderRepository());
        $service->create('pen');
        $this->assertCount(1, $service->list());
    }
}

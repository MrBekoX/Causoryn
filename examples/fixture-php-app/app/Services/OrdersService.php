<?php

namespace App\Services;

use App\Repositories\OrderRepository;

class OrdersService
{
    public function __construct(private OrderRepository $repository)
    {
    }

    public function create(string $item): string
    {
        $this->validate($item);

        return $this->repository->save($item);
    }

    public function list(): array
    {
        return $this->repository->all();
    }

    private function validate(string $item): void
    {
        if ($item === '' || strlen($item) > 80) {
            throw new \InvalidArgumentException('item is invalid');
        }
    }
}

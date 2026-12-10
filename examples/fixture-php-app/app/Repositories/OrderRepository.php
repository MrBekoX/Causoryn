<?php

namespace App\Repositories;

class OrderRepository
{
    /** @var string[] */
    private array $items = [];

    public function save(string $item): string
    {
        $this->items[] = $item;

        return $item;
    }

    public function all(): array
    {
        return $this->items;
    }
}

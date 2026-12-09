<?php
namespace Acme;

if (\class_exists(Money::class, false)) {
    return;
}

interface Currency
{
    const DEFAULT = 'EUR';
}

class Money implements Currency
{
    public static function of(int $amount): self
    {
        return new self($amount);
    }

    public function __construct(public int $amount)
    {
    }
}

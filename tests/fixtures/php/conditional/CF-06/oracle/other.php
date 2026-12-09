<?php
namespace Acme;

class Money
{
    public static function of(int $amount): self
    {
        echo "other Money::of\n";
        return new self($amount);
    }

    public function __construct(public int $amount)
    {
        echo "other constructor\n";
    }
}

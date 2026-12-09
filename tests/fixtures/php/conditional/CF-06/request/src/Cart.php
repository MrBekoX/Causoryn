<?php
namespace Acme\App;

use Acme\Money;

class Cart extends Money
{
    public function total(): int
    {
        return parent::of(1)->amount + self::of(2)->amount;
    }
}

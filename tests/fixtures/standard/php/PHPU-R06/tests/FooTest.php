<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

function make_app(bool $exit = true): string
{
    return 'app';
}

$app = make_app(exit: false);

class FooTest extends TestCase
{
    public function testA(): void {}
}

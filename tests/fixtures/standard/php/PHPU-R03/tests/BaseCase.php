<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

abstract class BaseCase extends TestCase
{
    public function testShared(): void {}
}

<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

class BeforeGuardTest extends TestCase
{
    public function testA(): void {}
}

if (! extension_loaded('xyz_not_loaded')) {
    return;
}

<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

if (! extension_loaded('json')) {
    return;
}

class AfterGuardTest extends TestCase
{
    public function testA(): void {}
}

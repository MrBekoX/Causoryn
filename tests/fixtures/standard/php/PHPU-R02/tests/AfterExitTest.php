<?php

namespace Tests;

use PHPUnit\Framework\TestCase;

extension_loaded('json') or exit;

class AfterExitTest extends TestCase
{
    public function testA(): void {}
}

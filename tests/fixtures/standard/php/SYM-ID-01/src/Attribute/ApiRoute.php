<?php

namespace App\Attribute;

use Symfony\Component\Routing\Attribute\Route;

#[\Attribute(\Attribute::TARGET_METHOD)]
class ApiRoute extends Route
{
    public function __construct(string $path)
    {
        parent::__construct('/api' . $path, methods: ['GET']);
    }
}

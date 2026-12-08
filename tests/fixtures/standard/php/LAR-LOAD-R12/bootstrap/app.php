<?php

use Illuminate\Foundation\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: [__DIR__.'/../routes/web.php', __DIR__.'/../routes/dev.php'],
        commands: __DIR__.'/../routes/console.php',
    )
    ->create();

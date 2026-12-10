<?php

use Illuminate\Foundation\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withProviders([App\Providers\RouteServiceProvider::class])
    ->create();

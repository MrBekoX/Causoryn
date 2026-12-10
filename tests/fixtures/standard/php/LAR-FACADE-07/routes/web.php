<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

/** @var \Illuminate\Routing\Router $router */
$router = app('router');
$router->get('/a', [UserController::class, 'index']);
app('router')->get('/b', [UserController::class, 'index']);
app()->make('router')->prefix('v2')->group(function () use ($router) {
    $router->get('/c', [UserController::class, 'index']);
});

<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('v1')->group(function ($router) {
    $router->get('/users', [UserController::class, 'index']);
});

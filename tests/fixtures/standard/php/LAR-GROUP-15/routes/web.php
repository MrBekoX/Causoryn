<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

$routes = function () {
    Route::get('/users', [UserController::class, 'index']);
};
Route::prefix('v2')->group($routes);

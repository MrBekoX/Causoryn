<?php

use App\Http\Controllers\OrdersController;
use Illuminate\Support\Facades\Route;

Route::get('/orders', [OrdersController::class, 'index']);
Route::post('/orders', [OrdersController::class, 'store']);

Route::prefix('admin')->group(function () {
    Route::get('/orders', [OrdersController::class, 'index']);
});

Route::get('/health', fn () => 'ok');

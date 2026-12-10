<?php

use Illuminate\Support\Facades\Route;
use App\Http\Controllers\UserController;

Route::prefix('/api/')->group(function () {
    Route::prefix('v1')->group(function () {
        Route::group(['prefix' => '/users/'], function () {
            Route::get('/{id}', [UserController::class, 'show']);
            Route::get('list/', [UserController::class, 'index']);
        });
    });
});

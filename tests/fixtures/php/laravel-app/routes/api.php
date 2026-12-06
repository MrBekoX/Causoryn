<?php

use App\Http\Controllers\UserController;

Route::get('/api/users', [UserController::class, 'index']);
Route::group(['prefix' => 'v1'], function () {
    Route::post('/api/users', [UserController::class, 'store']);
});

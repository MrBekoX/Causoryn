<?php

use App\Http\Controllers\Admin\ReportController as Reports;
use App\Http\Controllers\InvokableController;
use App\Http\Controllers\UserController;
use Illuminate\Support\Facades\Route;

Route::get('/users', [UserController::class, 'index']);
Route::post('/users', 'App\Http\Controllers\UserController@store');
Route::put('users/{id}', [UserController::class, 'update'])->name('users.update')->middleware('auth');
Route::patch('/reports', [Reports::class, 'patch']);
Route::delete('/users/{id}', [\App\Http\Controllers\UserController::class, 'destroy']);
Route::options('/options', [UserController::class, 'options']);
Route::any('/any', [UserController::class, 'index']);
Route::get('/invokable', InvokableController::class);
Route::get('/closure', function () {
    return 1;
});
Route::get('/arrow', fn () => 1);
Route::get($dynamicPath, [UserController::class, 'index']);
Route::get('/computed/' . $suffix, [UserController::class, 'index']);

Route::prefix('admin')->group(function () {
    Route::get('/reports', [Reports::class, 'index']);
    Route::prefix('v2')->middleware('auth')->group(function () {
        Route::get('/reports', [Reports::class, 'index']);
    });
});

Route::middleware('auth')->get('/chained', [UserController::class, 'index']);
Route::controller(UserController::class)->group(function () {
    Route::get('/grouped', 'index');
});

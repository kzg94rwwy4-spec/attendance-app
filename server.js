const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const bodyParser = require('body-parser');

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(bodyParser.json());

// 数据库连接池（请根据实际环境配置）
const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || 'localhost',
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || '',
    database: process.env.MYSQL_DATABASE || 'attendance',
    port: process.env.MYSQL_PORT || 3306,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

const promisePool = pool.promise();

// ========== 自动创建表结构 ==========
const initSQL = `
    CREATE TABLE IF NOT EXISTS projects (
        id INT PRIMARY KEY AUTO_INCREMENT,
        name VARCHAR(100) NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
        id INT PRIMARY KEY AUTO_INCREMENT,
        project_id INT NOT NULL,
        record_date DATE NOT NULL,
        work_type ENUM('full', 'morning', 'afternoon', 'rest') NOT NULL,
        rest_reason ENUM('normal', 'holiday', 'sick', 'other') NULL,
        overtime_hours DECIMAL(4,1) DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY unique_record (project_id, record_date),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    INSERT IGNORE INTO projects (name) VALUES ('默认项目');
`;
//promisePool.query(initSQL).catch(console.error);
// =================================

// ---------- 工程项目 API ----------
// 获取所有项目
app.get('/api/projects', async (req, res) => {
    try {
        const [rows] = await promisePool.query('SELECT * FROM projects ORDER BY id');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 添加项目
app.post('/api/projects', async (req, res) => {
    const { name } = req.body;
    if (!name) return res.status(400).json({ error: '项目名称不能为空' });
    try {
        const [result] = await promisePool.query('INSERT INTO projects (name) VALUES (?)', [name]);
        res.status(201).json({ id: result.insertId, name });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({ error: '项目名称已存在' });
        }
        res.status(500).json({ error: err.message });
    }
});

// 删除项目（会级联删除关联记录）
app.delete('/api/projects/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const [result] = await promisePool.query('DELETE FROM projects WHERE id = ?', [id]);
        if (result.affectedRows === 0) return res.status(404).json({ error: '项目不存在' });
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------- 考勤记录 API ----------
// 获取某个项目某个月的所有记录（格式：YYYY-MM）
app.get('/api/records', async (req, res) => {
    const { projectId, yearMonth } = req.query;
    if (!projectId || !yearMonth) {
        return res.status(400).json({ error: '缺少项目ID或年月参数' });
    }
    const startDate = `${yearMonth}-01`;
    const endDate = `${yearMonth}-${new Date(new Date(yearMonth).getFullYear(), new Date(yearMonth).getMonth() + 1, 0).getDate()}`;
    try {
        const [rows] = await promisePool.query(
            `SELECT 
                DATE_FORMAT(record_date, '%Y-%m-%d') as record_date,
                work_type,
                rest_reason,
                overtime_hours
             FROM attendance_records 
             WHERE project_id = ? AND record_date BETWEEN ? AND ?`,
            [projectId, startDate, endDate]
        );
        const recordsMap = {};
        rows.forEach(row => {
            recordsMap[row.record_date] = {
                work_type: row.work_type,
                rest_reason: row.rest_reason,
                overtime_hours: row.overtime_hours
            };
        });
        res.json(recordsMap);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 保存或更新某一天的记录
app.post('/api/records', async (req, res) => {
    const { projectId, recordDate, workType, restReason, overtimeHours } = req.body;
    if (!projectId || !recordDate || !workType) {
        return res.status(400).json({ error: '缺少必要参数' });
    }
    try {
        await promisePool.query(
            `INSERT INTO attendance_records (project_id, record_date, work_type, rest_reason, overtime_hours)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
             work_type = VALUES(work_type),
             rest_reason = VALUES(rest_reason),
             overtime_hours = VALUES(overtime_hours)`,
            [projectId, recordDate, workType, restReason || null, overtimeHours || 0]
        );
        res.status(200).json({ message: '保存成功' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 删除某一天的记录
app.delete('/api/records', async (req, res) => {
    const { projectId, recordDate } = req.body;
    if (!projectId || !recordDate) {
        return res.status(400).json({ error: '缺少项目ID或日期' });
    }
    try {
        const [result] = await promisePool.query(
            'DELETE FROM attendance_records WHERE project_id = ? AND record_date = ?',
            [projectId, recordDate]
        );
        if (result.affectedRows === 0) return res.status(404).json({ error: '记录不存在' });
        res.status(204).send();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 获取统计数据（总工天、总加班小时）
app.get('/api/statistics', async (req, res) => {
    const { projectId } = req.query;
    if (!projectId) return res.status(400).json({ error: '缺少项目ID' });
    try {
        const [rows] = await promisePool.query(
            `SELECT 
                SUM(CASE 
                    WHEN work_type = 'full' THEN 1
                    WHEN work_type IN ('morning', 'afternoon') THEN 0.5
                    ELSE 0
                END) AS total_work_days,
                SUM(overtime_hours) AS total_overtime
             FROM attendance_records
             WHERE project_id = ?`,
            [projectId]
        );
        res.json({
            totalWorkDays: rows[0].total_work_days || 0,
            totalOvertime: rows[0].total_overtime || 0
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.listen(port, () => {
    console.log(`后端服务运行在 http://localhost:${port}`);
});
